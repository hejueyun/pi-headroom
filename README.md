# pi-image-headroom

English · [中文](README.zh-CN.md)

A [pi](https://pi.dev) extension for local models on [Basalt](https://github.com/jesdga95/basalt). It shrinks pictures that the server has too little VRAM left to read.

Without it, a long conversation on a small card ends like this, and the turn is lost:

```text
400: the image could not be read: the image needs 1.30 GiB of expert-cache slots
and the cache's 739 live slots hold 1.22 GiB
```

With `vision: dynamic`, Basalt borrows VRAM from its expert cache to read a picture. The conversation takes its memory from the same cache, so the longer it gets, the smaller the picture that still fits. Subagents and other sessions on the same server count too.

## Install

```bash
pi install git:github.com/hejueyun/pi-headroom
```

There is nothing else to do. (`npm:pi-headroom` is a different project, for compressing context.)

## What it does

**Before a tool's picture enters the conversation** (`read`, MCP servers, screenshots), it asks Basalt how much of the expert cache is in VRAM right now:

| VRAM left | Picture | Note to the model |
| --- | --- | --- |
| enough | unchanged | none |
| too little for this picture | shrunk to the largest size that fits | its old and new size, and to crop the original if it needs detail |
| too little for any picture | left out | to stop trying and ask you to run `/compact` |

**When Basalt refuses a picture all the same**, because you attached it yourself or the model has no numbers yet, the pictures of that turn are shrunk and the turn goes on by itself. The refusal says how much was needed and how much was left. Two refusals are enough to work out what pictures cost for a new model, and from then on, until pi is closed, they are shrunk beforehand. After three tries the pictures are left out.

It adds nothing to the system prompt and never changes files on disk. With other servers it does nothing.

## Test

Real pi 1.12.0 with Qwen4-35B-A3B on Basalt 0.12.0 (NVFP4, int8 KV, 240K context, two slots, MTP drafter), RTX 5060 8 GB, WSL2, 2026-12-31. A conversation of about 180K tokens, then five questions about new pictures: a photo, a phone screenshot (1080×1920), a long web page (1200×6000), three pictures in one turn, and one attached to the message (2000×1500).

| | Conversations | Answered right | Ended in the 400 error |
| --- | --- | --- | --- |
| Without | 2 | 2 of 10 | 8 |
| With | 2 | 10 of 10 | 0 |
| With, under a model name it has no numbers for | 2 | 7 of 7 | 0 |

The long page was the only one that worked without the extension, since pi itself makes it small. In a short conversation no picture was touched.

A shrunk picture loses small print. In another run, with a line in 15-pixel type on a 2000×1500 picture, the model cropped the original as the note says in three of four conversations, and could still read it in the fourth.

The numbers for Qwen4 come from what Basalt said when it refused pictures: 1.02 GiB for 1 megapixel, 1.08 for 1.5, 1.15 for 2, 1.29 for 3, 1.44 for 4.

## Settings

Optional, in `~/.pi/agent/image-headroom.json`. These are the defaults:

```json
{
  "enabled": true,
  "language": "en",
  "marginGiB": 0.03,
  "minMegapixels": 0.2,
  "models": {
    "qwen4-35b-a3b": { "baseGiB": 0.875, "perMegapixelGiB": 0.144 }
  }
}
```

- `language`: language of the notes, `en` or `zh`.
- `marginGiB`: kept free, because the conversation grows a little before the picture is read.
- `minMegapixels`: when only smaller pictures than this would fit, the picture is left out.
- `models`: what a picture costs. A name matches when it is part of the model id in pi. A model that is not listed works too, but its first large picture is refused twice before it fits.

### Numbers for another model

Only Qwen4-35B-A3B has been measured. For another one, make Basalt refuse two pictures of different sizes in a long conversation. The errors say what each needed:

```text
perMegapixelGiB = (need2 - need1) / (megapixels2 - megapixels1)
baseGiB         = need1 - perMegapixelGiB * megapixels1
```

Pull requests with numbers are welcome.

## Limits

- A picture you attach yourself is only shrunk after Basalt has refused it, so you still see the error once.
- pi's error line stays in the terminal; the answer follows below it.
- Do not use it when the encoder has a card of its own (`vision` set to a GPU number) or runs on the CPU: nothing is borrowed there.
- It looks at the first GPU only.
- Video is not handled.

## Development

```bash
npm test
```

Needs Node.js 22.18 or newer, no dependencies. MIT.
