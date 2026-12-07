# ST-BetterImgGen — Better Image Generation for SillyTavern

A powerful replacement extension for SillyTavern's built-in Stable Diffusion extension, providing full control over ComfyUI-powered image generation.

## Features

- **Named Configurations** — Keep a full setup per image model (workflow, model, sampler, LoRA stack, prompt format, modes) and switch between them; edits are saved or reverted explicitly
- **Card Links** — Point a character card at a config and its chats generate with that config, without ever switching the one you are editing
- **Prompt Formats** — Each config asks the LLM for Danbooru tags or natural-language prompts
- **Modes and Templates** — Each config has its own modes (Current Scene, Custom, No Context, Portraits, plus your own); a shared template library to start them from
- **LoRA Stack** — An ordered stack of LoRAs per config, each switched on or off with its own strength; style LoRAs stay always on while scene LoRAs fire on prompt keywords, and their trigger words are added to the prompt for you. Add LoRAs from a searchable list of what the server has, and pick trigger words from the tag frequencies read out of the LoRA file itself
- **LoRA Themes** — Describe a triggered LoRA with **Use when** and the LLM is told about it through `[[loras]]` before it writes the prompt, so it aims at that row's keyword deliberately instead of hitting it by chance
- **Image Workbench** — an advanced edit screen on every generated image: the image and its attempts beside the prompt, the seed and the LoRA stack. Tweak, regenerate and compare, with the seed locked so a difference is your edit and not new noise; attempts are held in the screen until you accept one, and the stack you arrive at can be saved back over that of the config the image was made under
- **Per-Character SD Tags** — Store character tags once and have tag-format configs swap them in for `[[Name]]`
- **Full Generation Pipeline** — From chat context to ComfyUI image output with swipe history
- **Wand Menu** — Generate, configure and manage character tags from the extensions bar

## Installation

ST-BetterImgGen consists of two parts that must both be installed:

### 1. Client-Side Extension

Place the extension folder into SillyTavern's third-party extensions directory:

```
SillyTavern/
├── public/
│   └── scripts/
│       └── extensions/
│           └── third-party/
│               └── better-img-gen/     ← copy everything here
│                   ├── manifest.json
│                   ├── index.js
│                   ├── settings-model.js
│                   ├── config-draft.js
│                   ├── prompt-pipeline.js
│                   ├── lora-stack.js
│                   ├── image-workbench.js
│                   ├── config-links.js
│                   └── style.css
```

For Docker, ensure the `extensions` volume mount in your `docker-compose.yaml` maps to this directory:

```yaml
volumes:
  - "./extensions:/home/node/app/public/scripts/extensions/third-party"
```

### 2. Server Plugin

Copy `st-betterimgen.cjs` into SillyTavern's `plugins` directory:

```
SillyTavern/
├── plugins/
│   └── st-betterimgen.cjs              ← copy the plugin here
├── config/
│   └── config.yaml                     ← add setting below
├── data/
└── extensions/
```

For Docker, ensure the `plugins` volume mount is present:

```yaml
volumes:
  - "./plugins:/home/node/app/plugins"
```

### 3. Enable Server Plugins

Add this line to `config/config.yaml`:

```yaml
enableServerPlugins: true
```

### 4. Restart SillyTavern

After restarting:

- The extension appears as **"Better Image Generation"** in the extensions panel
- The server plugin mounts at `/api/plugins/st-betterimgen/` and handles all ComfyUI API calls
- The wand icon (fa-wand-sparkles) appears in the extensions bar for quick access

## Configuration

Open the settings modal from the wand icon in the extensions bar, or navigate to:
- **Extensions → Better Image Generation** in the SillyTavern settings

### First-Time Setup

1. Under **Server**, enter your ComfyUI URL (e.g. `http://127.0.0.1:8188`) and click **"Test Connection"**
2. Under **Generation**, pick the prompt format, load a workflow JSON file (file picker or paste) and set the model, sampler, steps and so on
3. Set your Style Prefix and Negative Prompt
4. Click **Save** in the config bar

Existing settings are moved into a config named `Default` the first time this version loads.
Use **New** or **Duplicate** in the config bar to set up another model, and the dropdown to switch.

## Usage

Open the wand menu in the extensions bar and choose **Generate Image**. Pick a mode of the active config;
Portraits asks for a character name, Custom and No Context ask for a description.

### Adjusting an image

Hover a generated image in the chat and press the slider button in its corner to open the **Image Workbench**.
The image and every attempt you make sit beside the prompt, the seed and the LoRA stack that produced it.

- Switch LoRAs on and off, drag their strengths, add or remove rows, then **Regenerate** (or `Ctrl+Enter`)
- The seed is **locked** by default, so a change in the result is your edit rather than fresh noise
- Trigger words are re-derived from the active rows on every attempt, so swapping a LoRA never leaves the
  previous one's triggers behind in the prompt
- Attempts are held in the screen — nothing reaches the chat, or SillyTavern's image store, until **Accept**
- **Save stack to config** writes the stack you ended up with over that of the config the image was made
  under — named on the button, since a re-render follows the image rather than the chat

Images generated before this version carry no stack, so the workbench falls back to the active config's and
says so.

### Telling the LLM which LoRA themes exist

A keyword-triggered LoRA only applies when its keyword turns up in the prompt, which until now was left to
chance: the LLM wrote the prompt knowing nothing about your stack. Fill in **Use when** on a triggered row
to describe the row's theme, and put `[[loras]]` in a mode's instruction to have the LLM told about it
before it writes.

```
Use the list below to target specific themes. If the scene matches one, include
that keyword in your tags; if none of them match, ignore the list entirely.
[[loras]]
```

`[[loras]]` becomes one line per described row, built from the row's own fields:

```
dungeon, dungeon crawl - the location is a dungeon, cellar, crypt or similar
theme park, fairground - the scene is set in a theme park or fairground
```

- The label is the row's **Trigger keywords** verbatim, so the keyword the LLM is told to write is the one
  the matcher listens for — the two cannot drift apart and leave the LoRA silently never loading
- Only **triggered** rows that are switched on are listed; an always-on row applies whatever the prompt says
- Leaving **Use when** empty keeps a row off the list, so nothing changes until you fill one in
- A row with a condition but no keywords is marked **needs a keyword** and left out: there is nothing to
  name it by
- Only modes containing `[[loras]]` send the list, so the stock modes are untouched until you add it
- With no row described, the placeholder takes its whole paragraph with it, rather than leaving the sentence
  that introduces the list pointing at nothing
- The LoRA Stack panel previews the exact list and names the modes that receive it

Expect triggered rows to fire considerably more often afterwards — the model is now aiming at your keywords
rather than hitting them by accident. If a LoRA turns up where you do not want it, narrow its **Use when**
rather than its keywords.

### Linking a config to a character card

Open the **Card Links** panel in the settings modal, link a card to a config, and its chats generate with
that config. It is its own panel rather than part of Characters: the two are keyed differently — a link
belongs to a card, the SD tags belong to a character name.

- The link is resolved when the **Generate Image** dialog opens, which says which config it is using and why
- Nothing is switched behind your back: the active config — the one the settings modal edits — stays where
  you left it, so linking cannot quietly change what Save overwrites
- A card with no link uses the active config, as do group chats
- Links are per **card**, keyed by its avatar filename, not per character inside it. A scenario card with
  several characters is one link; for per-character looks, use keyword-triggered rows in the LoRA stack
- Deleting a config unlinks the cards that pointed at it, and says which ones
- A link whose card has been deleted or re-imported is listed as **dangling**, with a button to drop it

## Development

Files are structured for direct use in SillyTavern's third-party extension system:

```
better-img-gen/
├── manifest.json                — Extension manifest
├── index.js                     — Main extension logic and UI
├── settings-model.js            — Settings shape, configs, v1 migration
├── config-draft.js              — Settings modal draft and config actions
├── prompt-pipeline.js           — Prompt replacement passes
├── lora-stack.js                — LoRA selection, trigger words, LoRA Loader state
├── image-workbench.js           — Per-image record, attempt session, config diffing
├── config-links.js              — Character card → config links, pruning, row ordering
├── tests/                       — node --test tests/<file>.test.js
├── style.css                    — UI styles
├── st-betterimgen.cjs           — ST server plugin (ComfyUI proxy)
└── README.md
```

## License

MIT