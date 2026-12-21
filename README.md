<h1>
  <img src="docs/logo.svg" width="44" height="44" align="absmiddle" alt="">
  Mattebox
</h1>

[![Quality](https://github.com/jboix/mattebox/actions/workflows/quality.yml/badge.svg)](https://github.com/jboix/mattebox/actions/workflows/quality.yml)
[![npm version](https://img.shields.io/npm/v/mattebox)](https://www.npmjs.com/package/mattebox)
[![node](https://img.shields.io/badge/node-%3E%3D20.19-brightgreen)](https://nodejs.org)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)

Mattebox is a modular adaptive-streaming engine for HLS and DASH. It is a small
kernel plus stages. You add the stages you need, and the rest stays out of
your bundle. It has zero runtime dependencies and uses only
MSE, EME, and standard web platform APIs.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/size-chart-dark.svg">
  <img alt="Bundle size of adaptive streaming engines, min+gzip, each engine's compatibility build. Mattebox with every stage, transmux worker inside, is 96.1 KB, hls.js 184.1 KB, Shaka Player 267.0 KB, dash.js 297.3 KB." src="docs/size-chart-light.svg">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/hls-chart-dark.svg">
  <img alt="Bundle size of engines that play HLS with fMP4 and MPEG-TS segments and DRM, min+gzip. The figures are in the chart." src="docs/hls-chart-light.svg">
</picture>

The second chart compares HLS alone: fMP4 and MPEG-TS segments, and DRM,
without a player interface. Each row is the smallest build its project
publishes with that reach.

- The Mattebox row is the `hls-ts-drm` preset, in its default ES2015 build.
- The hls.js row is its full ES module build. Its light build has no DRM.
- The Shaka Player row is its ES2021 HLS build.
- The Bitmovin Player row is the modules of its package that HLS, MPEG-TS
  and DRM need, in their `.prod.js` files.

`pnpm run size-chart` regenerates the charts.

## Quick start

Install the package:

```sh
npm install mattebox --save
```

Create an engine with the stages you need, attach it to a `<video>`
element, and load a manifest.

```ts
import { mattebox } from 'mattebox';
import hlsCmaf from 'mattebox/protocols/hls-cmaf';
import abr from 'mattebox/stages/abr';

const engine = mattebox({ stages: [hlsCmaf(), abr()] });

await engine.attach(document.querySelector('video'));
engine.load('https://example.com/stream/master.m3u8');
```

The element keeps its native API. Call `play()`, read `currentTime`, and use
the browser controls as usual.

Without a bundler, one script tag loads everything behind a `mattebox`
global with the same API.

```html
<script src="https://cdn.jsdelivr.net/npm/mattebox/dist/cdn/mattebox.min.js"></script>
<script>
  const engine = mattebox({ stages: [mattebox.hlsCmaf(), mattebox.abr()] });
</script>
```

The [guide](docs/guide/README.md) covers the rest, starting with
[Getting started](docs/guide/01-getting-started.md).

## Player

Mattebox is the engine. Try it in the
[playground](https://engine.mattebox.ch/), which lets you load streams
and pick stages in the browser. If you want a finished player on top of it,
with controls, a theme, and a UI you can customize, use the sibling projects:

- [mattebox-player](https://github.com/jboix/mattebox-player): a ready-made
  player built on Mattebox. Try the [demo](https://demo.mattebox.ch/).
- [mattebox-player-editor](https://github.com/jboix/mattebox-player-editor):
  a visual theme editor for the player. Open the
  [editor](https://editor.mattebox.ch/) to customize it.

## Presets

A preset is an engine with a fixed set of stages, exported from
`mattebox/presets/<name>`:

```ts
import hls from 'mattebox/presets/hls';

const engine = hls({ config: { bufferGoalSeconds: 40 } });
```

Every preset plays on demand and live, adapts quality, recovers, switches
audio, and renders WebVTT and CEA-608 captions. The name says what it adds: `-ts` for MPEG-TS
segments, `-drm` for protected content.

| Preset        | Line             | MPEG-TS | DRM |
| ------------- | ---------------- | ------- | --- |
| `hls`         | HLS              |         |     |
| `hls-drm`     | HLS              |         | yes |
| `hls-ts`      | HLS              | yes     |     |
| `hls-ts-drm`  | HLS              | yes     | yes |
| `dash`        | DASH             |         |     |
| `dash-drm`    | DASH             |         | yes |
| `dual`        | HLS + DASH       |         |     |
| `dual-drm`    | HLS + DASH       |         | yes |
| `dual-ts`     | HLS + DASH       | yes     |     |
| `dual-ts-drm` | HLS + DASH       | yes     | yes |
| `hls-ll`      | LL-HLS           |         |     |
| `dash-ll`     | LL-DASH          |         |     |
| `dual-ll`     | LL-HLS + LL-DASH |         |     |
| `full`        | LL-HLS + LL-DASH | yes     | yes |
| `kernel`      | none             |         |     |

`full` is the Mattebox bar in the chart above. See
[Size per preset](docs/guide/02-presets-and-stages.md#size-per-preset) for the others.

## Documentation

- [Guide](docs/guide/README.md): how to use the engine, one chapter per topic.
- [mattebox.ch](https://mattebox.ch/docs/engine/): the guide on the website, one version per release.
- [Architecture](docs/architecture.md): how the engine is built, how a stage plugs in, and the decisions behind it.
- [Stability](docs/stability.md): what you can rely on before 1.0, and what 1.0 promises.
- [Playground](https://engine.mattebox.ch/): try streams and stages in the browser.

## Contributing

See the [contributing guide](docs/CONTRIBUTING.md). Participation is governed
by the [Code of Conduct](docs/CODE_OF_CONDUCT.md). Vulnerabilities go through
[SECURITY.md](docs/SECURITY.md). Barriers for people with disabilities go
through the [accessibility statement](docs/ACCESSIBILITY.md).

The node and Chromium test tiers cover 93% of the lines in `src/` (2026-10-16).
CI fails below 91%.

## License

MIT, see [LICENSE](LICENSE).
