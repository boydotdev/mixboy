<h1 align="center">MixBoy</h1>
<p align="center"><strong>Patch your sources, ride the faders and print the take.</strong></p>

<p align="center">
  <a href="https://mix.boy.dev"><img src="https://img.shields.io/badge/Live-mix.boy.dev-e7b743?style=flat-square" alt="Open MixBoy"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-24292f?style=flat-square" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/Stack-React%20%2B%20AudioWorklet-24292f?style=flat-square" alt="React + AudioWorklet">
</p>

<a href="docs/screenshots/four-channel-mix.png"><img src="docs/screenshots/four-channel-mix.png" alt="MixBoy playing a four-channel mix with live meters, trim, pan, file decks and a stereo master" width="100%"></a>

## Showcase

<p align="center">
  <a href="docs/screenshots/print-master-and-stems.png"><img src="docs/screenshots/print-master-and-stems.png" alt="MixBoy actively recording the stereo master and all four channel stems at 24-bit PCM" width="92%"></a>
  <br><sub>The master and four stems recording from a shared sample boundary.</sub>
</p>

## Set up the console

- **Patch a source.** Add audio files, an interface, browser or system audio where capture is supported, or a built-in line-check tone. Set trim, level, pan, mute and solo per channel and monitor through a limited stereo master.
- **Dock instruments and effects.** Each copy of a docked Boy tool gets an independent strip. FxBoy can receive sends and return processed audio. Lock performance keys to one docked tool while keeping the console available.
- **Save the session.** **Save Project** bundles strip settings and the original audio files into a portable `.mixboy` archive. Live devices reconnect on request and docked apps reopen in fresh sessions.

## Audio, MIDI and export

The mixer uses Web Audio. Compatible docked tools stream lossless stereo Float32 PCM through AudioWorklet, with a stereo Opus fallback for bridge compatibility. Internal MIDI buses **A–D** route between docked tools. The global transport starts file decks and sends MIDI Start, **24 PPQN** Clock and Stop to subscribed tools.

Open **PRINT**, choose the master and any channel stems, then start recording. MixBoy captures stereo **24-bit PCM WAV** at the engine's sample rate. It takes the master after the fader and safety limiter, before monitor DIM, and each channel after strip processing. **Stop & Save** downloads a single WAV or a ZIP of sample-aligned WAVs for the selected buses.

## Local development

Use Node.js 24 LTS.

```sh
npm ci
npm run dev       # http://localhost:5177
npm run build
npm run preview   # http://localhost:4177
npm test
```

Vite writes to `dist/`. The portable project format and restore logic live in [src/project](src/project/).

## License

[MIT](LICENSE). Part of the [boy.dev](https://boy.dev) music and audio suite.
