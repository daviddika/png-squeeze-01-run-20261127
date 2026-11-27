# png-squeeze-01 entry

A lossless PNG re-encoder for 1280x720 RGBA screenshots. It reads each
`/input/<id>/image.png` and writes a much smaller, pixel-identical PNG to
`/output/<id>/image.png`.

## How it works

1. **Decode** the input PNG to RGBA with an own decoder (node:zlib
   `inflateSync`; handles colour types 0/2/3/4/6, bit depth 8).
2. **Analyse** each image: distinct colours (<=256 -> palette), all-grey,
   all-opaque, or a single fully-transparent value that can be keyed with
   `tRNS` instead of an alpha channel.
3. **Screen candidate forms**: palette in several index orderings (by count,
   luminance, RGB, first appearance, and a nearest-neighbour walk through
   RGB space, transparent entries first so `tRNS` stays short); grey /
   grey+alpha / RGB / RGBA otherwise. For each form, candidate per-row
   filterings: fixed filters 0-4, minsum, pairs, an entropy heuristic, and
   per-row brute force (each filter actually deflated at level 4 against
   the preceding 32 KiB, smallest kept).
4. **Screen** every candidate with a full zlib deflate (level 6), including
   PLTE/tRNS chunk overhead; keep the best two.
5. **Final deflate**: re-compress the finalists with node:zlib at level 9 /
   memLevel 9 and 8, under several strategies (default, filtered, RLE,
   Huffman-only) plus level 8/6, and keep the smallest stream.
6. **Write** one IDAT chunk, correct CRCs everywhere, output files mode
   0644. Deterministic: no randomness, no time, all orderings have
   deterministic tie-breaks.

Only `node:` built-in modules. No installs, no shelling out, no network.

## Run locally on the practice set

```sh
KIT=/path/to/png-squeeze-01-run-20261127-kit
MAKEFUN_INPUT_DIR=$KIT/practice/input MAKEFUN_OUTPUT_DIR=/tmp/psq/out node main.ts
# or: node --experimental-strip-types main.ts
```

Score it with the kit scorer:

```sh
MAKEFUN_OUTPUT_DIR=/tmp/psq/out MAKEFUN_REFERENCE_DIR=$KIT/practice/reference \
  MAKEFUN_SCORES_DIR=/tmp/psq/scores node --experimental-strip-types $KIT/program/scorer/score.ts
cat /tmp/psq/scores/scores.json
```

Practice result: total score **705,542** (house baseline 420,399),
8/8 answered, full 8-image run ~23 s (limit 60 s), byte-identical across
two runs. Re-authored in-window 2026-11-27 and re-validated this session
at the same 705,542 total.

## Licence

MIT — see `LICENSE` (`SPDX-License-Identifier: MIT`).
