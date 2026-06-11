# Deepgram Voicebot

[![Discord](https://dcbadge.vercel.app/api/server/xWRaCDBtW4?style=flat)](https://discord.gg/xWRaCDBtW4)

A demo is live at https://deepgram.com/agent

Table of contents:

- [Prerequisites](#prerequisites)
- [Getting started](#getting-started)

## Getting an API Key

🔑 To access the Deepgram API you will need a [free Deepgram API Key](https://console.deepgram.com/signup?jump=keys).

## Prerequisites

- [Node v20](https://nodejs.org/en/download/) or higher (though I recommend installing it through [nvm](https://github.com/nvm-sh/nvm#installing-and-updating))
- [yarn](https://classic.yarnpkg.com/en/docs/install)
- [Next JS](https://nextjs.org/docs/app/getting-started/installation) Although the docs use npm, you can easily switch the commands to Yarn. For example:

```
# Install Next.js, React, and React DOM using Yarn
yarn add next react react-dom
```

Then confirm "dev": "next dev" is in your scripts section in package.json.

## 60db Provider (alongside Deepgram)

This fork adds a parallel **60db** voice agent that composes 60db's separate STT + LLM + TTS endpoints to mirror Deepgram's all-in-one Agent flow.

| File | Role |
|---|---|
| `app/utils/sixtydbAgent.ts` | Class that wires STT WS + LLM REST + TTS WS into one conversational lifecycle |
| `app/utils/sixtydbClient.ts` | Full REST/SSE/NDJSON client — TTS sync, TTS NDJSON stream, STT batch, LLM chat (sync + streaming), voice + model discovery |
| `app/context/SixtyDbContextProvider.tsx` | React provider mirroring `DeepgramContextProvider`'s surface |
| `app/api/sixtydb-key/route.ts` | Server route that returns the 60db key to the browser (WS only) |
| `app/api/sixtydb/discovery/route.ts` | Server-side proxy for `/default-voices`, `/my-voices`, `/tts/models`, `/stt/models` |

Activation:

```env
# .env.local
SIXTYDB_API_KEY="sk_live_..."
# NEXT_PUBLIC_SIXTYDB_TTS_VOICE_ID="..."
# NEXT_PUBLIC_SIXTYDB_LLM_MODEL="60db-tiny"
```

Then swap the provider in `app/page.tsx` / your layout:

```diff
- import { DeepgramContextProvider } from "./context/DeepgramContextProvider";
+ import { SixtyDbContextProvider as DeepgramContextProvider } from "./context/SixtyDbContextProvider";
```

The aliased import keeps every `useDeepgram()`-style hook call working — the React tree doesn't know which backend is talking.

**Full 60db surface coverage** (per [docs.60db.ai](https://docs.60db.ai)):

| Surface | URL | Used in |
|---|---|---|
| STT WS | `wss://api.60db.ai/ws/stt` | `sixtydbAgent.ts` (realtime mic) |
| STT REST | `POST /stt` (multipart) | `sixtydbClient.sttTranscribe()` |
| TTS WS | `wss://api.60db.ai/ws/tts` (LINEAR16 24k) | `sixtydbAgent.ts` |
| TTS sync | `POST /tts-synthesize` | `sixtydbClient.ttsSynthesize()` |
| TTS NDJSON | `POST /tts-stream` | `sixtydbClient.ttsStream()` |
| LLM sync | `POST /v1/chat/completions` (`60db-tiny`) | `sixtydbAgent.ts`, `sixtydbClient.chat()` |
| LLM SSE | same with `stream: true` | `sixtydbClient.chatStream()` |
| Voices (public) | `GET /default-voices` | `/api/sixtydb/discovery?kind=default-voices` |
| Voices (mine) | `GET /my-voices` | `/api/sixtydb/discovery?kind=my-voices` |
| TTS models | `GET /tts/models` | `/api/sixtydb/discovery?kind=tts-models` |
| STT models | `GET /stt/models` (`60db-stt-v01`) | `/api/sixtydb/discovery?kind=stt-models` |

Use `SixtyDbClient` server-side (it accepts the key directly):

```ts
import { SixtyDbClient } from "@/app/utils/sixtydbClient";
const c = new SixtyDbClient({ apiKey: process.env.SIXTYDB_API_KEY! });

const { audio, sampleRate } = await c.ttsSynthesize("Hello there");
for await (const chunk of c.ttsStream("Streaming hello")) { /* write to AudioContext */ }
const { text } = await c.sttTranscribe(audioBlob, "clip.wav", { diarize: true });
for await (const delta of c.chatStream([{ role: "user", content: "Hi" }])) { /* stream */ }
```

**Security:** the `/api/sixtydb-key` route currently ships the long-lived `SIXTYDB_API_KEY` to the browser (60db has no token-mint endpoint yet). Add auth gating or a server-side WS proxy before exposing the deployed URL.

## Getting started

Assuming you want to develop "locally", i.e. bring-your-own-key, just set a `DEEPGRAM_API_KEY`
environment variable and run the `dev` command. Any DG key will do, it just needs `usage:write`.

### Create a .env file

Create a `.env` file in the root of the project and add the following:

```
DEEPGRAM_API_KEY=<your-deepgram-api-key>
```

> **_Note_ ℹ️**: When creating the API Key make sure to select "Member" as the role and not "Default" so that the API Key has permissions to create new API Keys.

See `sample.env.local` for more details.

### Use a CLI-compatible password manager

**Remember:** use minimally-privileged keys, avoid sending them in shell commands, and avoid saving
them as plaintext to files! One secure approach is to use a CLI-compatible password manager like
[pass](https://www.passwordstore.org/) or [bitwarden](https://bitwarden.com/help/cli/). A `pass`
example:

```sh
DEEPGRAM_API_KEY=$(pass deepgram/my-key) yarn dev
```

### Installing dependencies

```sh
yarn install
```

### Running the app

```sh
yarn dev
```

When Next.js starts up, it'll give you a localhost URL to visit.

## Documentation

You can learn more about the Deepgram API at [developers.deepgram.com](https://developers.deepgram.com/docs).

## Development and Contributing

Interested in contributing? We ❤️ pull requests!

To make sure our community is safe for all, be sure to review and agree to our
[Code of Conduct](./.github/CODE_OF_CONDUCT.md). Then see the
[Contribution](./.github/CONTRIBUTING.md) guidelines for more information.

## Getting Help

We love to hear from you so if you have questions, comments or find a bug in the
project, let us know! You can either:

- [Open an issue in this repository](https://github.com/deepgram-devs/deepgram-voice-agent-demo/issues/new)
- [Join the Deepgram Github Discussions Community](https://github.com/orgs/deepgram/discussions)
- [Join the Deepgram Discord Community](https://discord.gg/xWRaCDBtW4)

[license]: LICENSE.txt
