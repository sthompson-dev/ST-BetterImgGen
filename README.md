# ST-BetterImgGen — Better Image Generation for SillyTavern

A powerful replacement extension for SillyTavern's built-in Stable Diffusion extension, providing full control over ComfyUI-powered image generation.

## Features

- **Named Configurations** — Keep a full setup per image model (workflow, model, base model, sampler, style LoRAs, prompt format, modes) and switch between them; edits are saved or reverted explicitly
- **Card Links** — Point a character card at a config and its chats generate with that config, without ever switching the one you are editing
- **Prompt Formats** — Each config asks the LLM for Danbooru tags or natural-language prompts
- **Modes and Templates** — Each config has its own modes (Current Scene, Custom, No Context, Portraits, plus your own); a shared template library to start them from
- **Style LoRAs** — An ordered stack per config, each switched on or off with its own strength, all of them applying to every image that config makes. Add LoRAs from a searchable list of what the server has, and pick their activation tags from the tag frequencies read out of the LoRA file itself
- **Trigger LoRAs** — One universal list of content LoRAs shared by every config: each waits for one of its keywords to appear in the prompt, and fires only for configs whose **base model** it is ticked for. Set it up once instead of once per config
- **LoRA Themes** — Describe a trigger LoRA with **Use when** and the LLM is told about it through `[[loras]]` before it writes the prompt, so it aims at that keyword deliberately instead of hitting it by chance
- **Image Workbench** — an advanced edit screen on every generated image: the image and its attempts beside the prompt, the seed and the LoRA stack. Tweak, regenerate and compare, with the seed locked so a difference is your edit and not new noise; attempts are held in the screen until you accept one, and the stack you arrive at can be saved back over that of the config the image was made under
- **Per-Character SD Tags** — Store character tags once and have tag-format configs swap them in for `[[Name]]`
- **LoRA nicknames and thumbnails** — Name a LoRA what you actually call it, and see the preview image ComfyUI serves for it, on every card, every stack row and in the Add-LoRA picker
- **Character LoRAs** — Give a character a LoRA of their own and it loads whenever they turn up in a prompt, with its keyword injected where their tags go rather than at the front of the prompt
- **Full Generation Pipeline** — From chat context to ComfyUI image output with swipe history
- **Quick Bar** — A rail parked on the edge of the window: switch config, pick a mode and generate without going through the wand menu, with the progress of the current generation and the last few images on it. Drag it anywhere on either edge, or hide it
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

### The quick bar

A narrow tab sits on the right edge of the window. Click it and it slides out with everything you reach
for often: which config is active, which mode to use, and **Generate**. While a generation runs the bar
shows where it has got to, and the last three images it made sit at the bottom — click one to open it in
the workbench. **⚙ Settings** opens the full settings modal.

Drag the bar by its grip (⠿) to move it up and down, or across to the left edge; it stays where you put it.
To get rid of it, choose **◈ Hide quick bar** in the wand menu, and the same entry brings it back.

The config dropdown sets the **active** config. If the card you are chatting to is linked to a config, a
line under the dropdown says so — that link wins for this chat whatever is active, as it does everywhere else.

### Generating from the wand menu

Open the wand menu in the extensions bar and choose **Generate Image**. Pick a mode of the active config;
Portraits asks for a character name, Custom and No Context ask for a description.

### Adjusting an image

Hover a generated image in the chat and press the slider button in its corner to open the **Image Workbench**.
The image and every attempt you make sit beside the prompt, the seed and the LoRA stack that produced it.

- Switch LoRAs on and off, drag their strengths, add or remove rows, then **Regenerate** (or `Ctrl+Enter`)
- The seed is **locked** by default, so a change in the result is your edit rather than fresh noise
- Activation tags are re-derived from the active rows on every attempt, so swapping a LoRA never leaves the
  previous one's tags behind in the prompt
- Attempts are held in the screen — nothing reaches the chat, or SillyTavern's image store, until **Accept**
- The stack is grouped into **Style**, **Triggered** and **Character**. That order is the order the LoRAs
  are chained in, so ↑ and ↓ move a row within its own section only
- **Save style LoRAs to config** writes the config's own rows back over that config's — named on the
  button, since a re-render follows the image rather than the chat. The trigger and character rows are
  left alone: what you change on them applies to this image only

Images generated before this version carry no stack, so the workbench falls back to the active config's and
says so.

### Style LoRAs and Trigger LoRAs

LoRAs live in two places, and where one lives is what decides how it fires.

| | Style LoRAs | Trigger LoRAs | Character LoRAs |
|---|---|---|---|
| Where | Per config, under 🎨 Style LoRAs | Universal, under ⚡ Trigger LoRAs | On the character, under 👤 Characters |
| Fires | On every image that config makes | When one of its keywords is in the prompt | When that character is named in the prompt |
| Scoped by | The config it belongs to | The **base models** it is ticked for | The **base models** it is ticked for |
| Saved | With the config, on Save | Immediately, like the other universal panels | Immediately, with the character |

A style LoRA is the config's look. A trigger LoRA is content — a dungeon, an action, a costume — and it is
the same idea whatever checkpoint you are on, so it is set up once and every config can use it.

**Base models.** A LoRA only loads correctly on the architecture it was trained for, so each trigger LoRA
carries the list of base models it is for, and a config only sees the ones ticked for its own base model
(set under ⚙ Generation). A row with **no base ticked never fires at all** — it is marked *no base · never
fires* in red rather than silently doing nothing. Have the same concept as two files, one per base? Add
both as rows with the same keywords: both load for the configs they cover, and the LLM is still told about
the theme once.

**Order.** For one image the stack is the config's style LoRAs, in panel order, then the trigger LoRAs
that fired, in theirs, then one row per character the prompt named. Activation tags are prepended to the
prompt in the same order; a character's keyword is the exception and goes in beside their tags.

**Upgrading.** Existing keyword rows are moved out of your configs into the universal list on first load.
The same LoRA file set up in two configs becomes one row: the union of its keywords and of the base models
of the configs it came from, the first condition written, and the first row's strengths. You are told how
many moved and how many merged — check their base models afterwards.

### Naming LoRAs, and seeing them

`mjV6.safetensors` tells you nothing, and the file's own metadata is no better: across real LoRAs
`modelspec.title` and `ss_output_name` are usually whatever the trainer's output folder was called, so
they read as *lora* or *sdxl* far more often than as anything you would say out loud. So the name is
yours to give.

**Nicknames.** Every LoRA card has a **Nickname** box. It is saved against the filename, not the row, so
naming a file once names it everywhere — in each config's style stack, in the universal trigger list, on a
character, in the workbench and in the picker. Searching matches the nickname as well as the path. Clear
the box and the LoRA goes back to reading as its filename.

**Thumbnails.** ComfyUI serves a preview image for any model file, and the extension shows it beside the
name. It comes from an image sitting next to the LoRA with the same name:

```
loras/style/mjV6.safetensors
loras/style/mjV6.png            ← this, or mjV6.preview.png — any image type
```

Covers embedded in the safetensors itself are used too, where a file has them. A LoRA with no preview
shows an empty frame and works exactly as before, so there is nothing to set up and nothing to break.
Thumbnails need ComfyUI v0.3.10 or newer; on anything older they are simply absent. No CivitAI lookup is
involved — nothing leaves your network.

> Thumbnails load fastest with server plugin **v1.2.0 or newer**, which passes images through as images.
> An older plugin still shows them, more slowly, via base64. Re-copy `st-betterimgen.cjs` and restart
> SillyTavern to update it.

### Character LoRAs

A character may hold one LoRA, set under 👤 Characters next to their tags. It loads whenever that
character is named in a prompt, and its **keyword** goes into the prompt at the point their tags are
substituted — `[[Celeste]]` becomes `c3l3st3, blue hair, green eyes` — rather than at the front with the
other LoRAs' activation tags. In an image of two people a token at the front belongs to nobody; beside her
tags it has a chance of binding to her.

- **Base models** gate it exactly as they gate a trigger LoRA. A config on another base still gets the
  tags and simply skips the LoRA; a character with no base ticked is marked *no base · never loads*
- **Tags are optional.** A character whose LoRA carries the likeness needs none, and an empty tag box with
  a LoRA set is treated as a complete setup — no "no stored tags" warning when an image is generated
- **Two characters, two LoRAs** both load, and you are told, because two likenesses in one image tend to
  bleed into each other. Switch one off for a single attempt in the workbench
- **Danbooru-tag configs only.** A prose config never substitutes stored tags, and the keyword goes in at
  that substitution, so no character LoRA loads for one

Because the substitution is the only moment a character can be recognised — a step later their name *is*
the tags — the row is recorded against the image. Re-renders, swipes and the workbench all rebuild the
same stack from it.

### Telling the LLM which LoRA themes exist

A trigger LoRA only applies when its keyword turns up in the prompt, which until now was left to chance:
the LLM wrote the prompt knowing nothing about your LoRAs. Fill in **Use when** on a trigger LoRA to
describe its theme, and put `[[loras]]` in a mode's instruction to have the LLM told about it before it
writes.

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
- Only trigger LoRAs that are switched on **and ticked for this config's base model** are listed; a style
  LoRA applies whatever the prompt says, so listing one would only invite the model to force its theme in
- Two files for one idea — a dungeon LoRA for Illustrious and another for Pony — share a keyword and are
  listed as a single line, so the LLM is never told the same word twice
- Leaving **Use when** empty keeps a row off the list, so nothing changes until you fill one in
- A row with a condition but no keywords is marked **needs a keyword** and left out: there is nothing to
  name it by
- Only modes containing `[[loras]]` send the list, so the stock modes are untouched until you add it
- With no row described, the placeholder takes its whole paragraph with it, rather than leaving the sentence
  that introduces the list pointing at nothing
- The **Modes** panel previews the exact list for this config's base model and names the modes that
  receive it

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
├── settings-model.js            — Settings shape, configs, style/trigger rows, migrations
├── config-draft.js              — Settings modal draft and config actions
├── prompt-pipeline.js           — Prompt replacement passes
├── lora-stack.js                — Stack composition, base gating, LoRA Loader state
├── image-workbench.js           — Per-image record, attempt session, config diffing
├── config-links.js              — Character card → config links, pruning, row ordering
├── hud-state.js                 — Quick bar: where it is parked, progress stages, recent images
├── tests/                       — node --test tests/<file>.test.js
├── style.css                    — UI styles
├── st-betterimgen.cjs           — ST server plugin (ComfyUI proxy)
└── README.md
```

## License

MIT