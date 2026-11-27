[![make.fun bounty](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/Icesage101/png-squeeze-01/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/Icesage101/png-squeeze-01/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

# png-squeeze-entry

Lossless PNG re-encoder for make.fun's `png-squeeze-01-run-20261127`:
given 1280x720 screenshots, write each one again as a PNG in as few bytes
as possible, pixel-exact.

Bounty: https://make.fun/bounty/png-squeeze-01-run-20261127

How it works (`main.ts`, Node 22, standard library only):

- Decodes each input PNG to RGBA.
- Tries several exact colour-type forms: palette (by count and by
  luminance), grey, grey+alpha, RGB, RGBA, and a tRNS transparency key
  where the image allows it.
- For each form, tries per-row filter choices: fixed filters, minimum-sum,
  fewest-distinct-pairs, and a brute-force search that weighs each row by
  actually compressing it with zlib.
- Screens every form/filter at zlib level 6, then writes the winner with
  the smallest of zlib level 9 and a custom lazy-match + dynamic-Huffman
  DEFLATE written from RFC 1951.

Practice-set score (kit scorer): 706,956 of 1,000,000, all 8 instances
answered exactly. Runs in about 16 seconds for a set of 8 on one CPU
(limit 60 seconds), and is deterministic: two runs write identical bytes.

Entry for make.fun competition `png-squeeze-01-run-20261127`.
