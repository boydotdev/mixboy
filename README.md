# MixBoy

A local-first browser mix bus for audio interfaces, computer/tab audio, files, and the Boy music
tools. MixBoy supplies per-source trim, level, pan, mute, solo, metering, a limited stereo master,
monitor output selection, and a real-time PRINT path that captures the master and any individual
channels as stereo 24-bit PCM WAV files at the live engine sample rate.

Boy-suite sources use a direct cross-tab AudioWorklet link carrying lossless stereo Float32 PCM;
their two-quantum transport buffer is about 5.3 ms at 48 kHz. A high-bitrate stereo Opus route is
kept only for browsers that cannot create the PCM worklets.

The foreground dock can host multiple independent copies of any Boy-suite tool. Each copy gets its
own mixer strip and session-bound audio/MIDI bridge, with four internal MIDI buses (A–D) available
for routing between tools.

[Open MixBoy](https://mix.boy.dev). Built with React, TypeScript, Vite, Web Audio, and AudioWorklet.

## Printing master and stems

PRINT captures the live mix to disk as stereo **24-bit integer PCM WAV** at the running AudioContext
sample rate — there is no lossy fallback. The master is tapped post-master-fader and post
safety-limiter but before the DIM/monitor stage; each selected channel is tapped post-trim, pan,
mute/solo, and fader, before the master. A dedicated `mixboy-recorder` AudioWorklet (separate from
the bridge worklets) batches planar Float32 render blocks and transfers them off the audio thread;
every selected bus is armed and stopped on the same future render-frame boundary, so the master and
all stems share identical frame counts. If a source is removed mid-take its stem is silence-padded to
the common duration, and continuing or stopping after the last source is removed still works. WAV
encoding runs off the UI/audio path in a Web Worker (with an inline fallback). Selecting one target
downloads a timestamped `.wav`; selecting several downloads a STORE-mode ZIP of numbered stems plus
`master.wav`, with the PCM copied verbatim. Memory is bounded by a documented safe limit enforced
before the 4 GiB RIFF ceiling; hitting it stops and saves the take so far.

## Shared transport and locked controls

MixBoy is the transport authority for docked tools. Its MIDI endpoint announces a `clock` snapshot
on `mixboy:midi-ready` and in the `midi` capability of `mixboy:connect`. Snapshots contain
`{ playing, bpm, revision, positionBeats, changedAt }`; every state change is also sent as
`mixboy:transport`. While playing, one subscribed bus per endpoint carries standard MIDI Start
(`FA`), 24 PPQN Clock (`F8`), and Stop (`FC`) for compatibility. Realtime is deliberately sent once
per endpoint, not once per A-D subscription, so subscribing to every bus cannot multiply tempo.
Global Play starts paused file decks together and broadcasts Start/Clock; Stop halts and rewinds file
decks and broadcasts Stop. Tempo does not time-stretch imported audio files.

The dock's keyboard lock uses `mixboy-control-v1`. MixBoy posts only to the session's already-bound
exact origin/window with this shape:

```ts
{
  protocol: "mixboy-control-v1";
  type: "mixboy:control-input";
  sessionId: string;
  sourceId: "chopboy" | "kitboy" | "timbral" | "chordboy" | "fxboy";
  event: "keydown" | "keyup" | "release";
  key?: string; code?: string; repeat?: boolean;
  altKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean;
}
```

Receivers must verify `event.source === window.parent`, the exact MixBoy origin, their URL session,
and their own source id. MixBoy captures unmodified key events while locked; Escape always unlocks,
and blur, unlock, removal, or unmount emits `release` so receivers can clear every held note.

## Saving and loading a project

The console header's **PROJECT** bar names the session and offers **SAVE PROJECT** / **LOAD
PROJECT**. Saving downloads one portable `.mixboy` file — a ZIP holding a strict `mixboy.json`
manifest (format version 1) plus the original, un-re-encoded bytes of every imported audio file
under `audio/`. It captures ordered strips and their trim/level/pan/mute/solo, the master fader,
file deck loop + playhead, line-check tones, the docked Boy tools, and each FxBoy copy's send
routing. Nothing is uploaded; a `•` next to PROJECT marks unsaved changes.

Loading is transactional: MixBoy fully reads, validates, and decodes the archive before touching
the live graph, so a malformed or non-MixBoy file leaves your current mix, dock, routing, and
monitor audio untouched. A valid load then rebuilds the mixer once, preserving strip order and ids.

**Restore limits.** By design a project stores no streams, permissions, wake locks, output sink, or
any cross-origin tool-internal state:

- **Device and computer/tab sources** return as disconnected strips with a per-strip **RECONNECT**
  button. Reconnecting is always an explicit user gesture — a device uses the normal input
  selection/permission flow; computer audio calls `getDisplayMedia` again. Canceling leaves the
  placeholder intact.
- **Docked Boy tools** reload as fresh secure iframes. Their internal patch, document, and
  audio-enable state are tool-owned and are not restored; re-enable their audio to route again.
  FxBoy send selections reattach only after every restored strip id is mapped.
- **Tones and file decks** restore paused; the global transport **PLAY** resumes them so reopening a
  project never autoplays.

The `.mixboy` format and its restore APIs live in [`src/project/`](./src/project/).

All signal processing happens in the browser.

## Development

```sh
npm ci
npm run dev
npm run build
npm run preview
```

Vite serves development on port 5177 and writes the production bundle to `dist/`.
