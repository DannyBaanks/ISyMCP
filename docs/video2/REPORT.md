# Video 2.0 · local development pilot

**2026-12-11, Mexico City.** The detector recovered all labeled events in the generated test. The preregistered model comparison is **inconclusive**. Two B responses and zero C responses met the requested JSON shape. Keeping the same numerical pairs while unpacking nested fields shows a strong timing advantage on this single artificial task. See the [protocol](protocol.md), [operator guide](GUIA.md) and [raw answers and scores](evidence/pilot.json).

## Structured replication

See the [offline viewer](visor.html), [replication protocol](followup.md) and [all six responses](evidence/replication.json). The follow-up at 173c9d6 used the same media and the command `python3 scripts/video2/pilot.py --run-luna-synthetic --structured` (exit 0). All six responses met the schema. The single-clip result is separate from the original pilot. The comparison uses event boundaries, so recognizing a white sample without identifying its full interval can earn zero matches.

| Run | Arm | Visual TP / FP / FN | Audio TP / FP / FN | Visual MAE ms | Calls | Seconds | Processing ms | Reply bytes | Tokens in / out |
|---|---|---|---|---:|---:|---:|---:|---:|---:|
| 1 | C | 0 / 1 / 3 | 2 / 0 / 0 | — | 3 | 19.168 | 2817 | 86907 | 123852 / 410 |
| 2 | B | 0 / 0 / 3 | 2 / 0 / 0 | — | 3 | 18.566 | 429 | 8664 | 53854 / 550 |
| 3 | B | 3 / 0 / 0 | 2 / 0 / 0 | 0 | 5 | 26.369 | 683 | 17860 | 87052 / 802 |
| 4 | C | 0 / 1 / 3 | 2 / 0 / 0 | — | 3 | 26.005 | 2809 | 86907 | 125115 / 785 |
| 5 | B | 2 / 1 / 1 | 2 / 0 / 0 | 10 | 5 | 18.884 | 694 | 17860 | 86839 / 553 |
| 6 | C | 0 / 1 / 3 | 2 / 0 / 0 | — | 3 | 33.628 | 2793 | 86907 | 122501 / 472 |

Across repeats, B recovered 5/9 visual intervals with 1 false positive and a mean wall time of 21.273 seconds. C recovered 0/9 with 3 false positives and a mean of 26.267 seconds. Both recovered 6/6 acoustic intervals. In run 2 Luna selected just frames 5, 17 and 34, saw three white images and abstained. Run 3 checked all three neighborhoods and recovered the exact intervals. Run 5 inspected all three but ended the third flash 80 ms early. Repetitions of the same clip do not constitute nine independent events. No quota was purchased.

After the replication, c9e70c4 added frame_count and before/onset/return luma to the index. [Local evidence](evidence/timeline-context.json) verifies the measurements. A model benefit from those extra fields has not been established. [Final local regression](evidence/final-tests.txt) used `bun test --timeout 30000 tests/media-{evidence,pilot,unified,mcp,contact-sheet,transcription,audio,catalog}.test.ts` and exited 0. The scorer unit checks and typecheck also exited 0.

## Original pilot

All attempts used the same two-second synthetic Matroska source, 320×180 H.264, 25 fps, mono PCM at 16 kHz. The detector found [0.20,0.24), [0.68,0.76), [1.36,1.48) and both tone intervals exactly. The source SHA-256 was 139f16a13e1f4b29dfe82fefc829cdb489d35570afe3d3346e3ef576713e4635. The exact presentation times and selective JPEG hashes are in [timeline.json](evidence/timeline.json) and the three inspect JSON files. The demo regenerates these artifacts locally. No real episode was ingested.

The table reports **post-hoc** event matching for every row, including failures of the strict output contract. Calls include retries. Token figures come from the CLI and include cached input. Times include launch, preprocessing, calls and inference. Processing sums instrument service times in milliseconds. Reply sizes are serialized MCP content bytes, including base64. The raw file separates decoded JPEG sizes and cache usage.

| Run | Arm | Shape | Visual TP / FP / FN | Audio TP / FP / FN | Visual MAE ms | Calls | Seconds | Processing ms | Reply bytes | Tokens in / out |
|---|---|---|---|---|---:|---:|---:|---:|---:|---:|
| 1 | C | invalid | 0 / 0 / 3 | 2 / 0 / 0 | — | 4 | 22.831 | 2761 | 87062 | 116015 / 484 |
| 2 | B | valid | 3 / 0 / 0 | 2 / 0 / 0 | 20 | 6 | 22.440 | 684 | 17680 | 98392 / 610 |
| 3 | B | valid | 3 / 0 / 0 | 2 / 0 / 0 | 0 | 6 | 22.033 | 563 | 13302 | 84528 / 704 |
| 4 | C | invalid | 0 / 1 / 3 | 2 / 0 / 0 | — | 4 | 23.196 | 2791 | 87062 | 102386 / 725 |
| 5 | B | invalid | 3 / 0 / 0 | 2 / 0 / 0 | 0 | 7 | 24.675 | 1392 | 13457 | 84466 / 856 |
| 6 | C | invalid | 0 / 1 / 3 | 2 / 0 / 0 | — | 4 | 25.984 | 2767 | 87062 | 116209 / 562 |

Exploratory visual recall and F1 were 1 for B and 0 for C at ±40 ms per endpoint. Run 2 extended each end by exactly 40 ms. The historical sheet contains a white sample in cell 12 near the requested 1.3475 s. Runs 4 and 6 attributed it to 0.8575 s. A sampled image alone cannot determine the duration of a flash. Both arms recovered both acoustic intervals in each run after unwrapping alternate JSON structures. Neither arm was asked to invent a sound source. The baseline had access to audio_segments and a 4×4 sheet. B had the same audio tool plus the v2 timeline with embedded acoustic measurements and selective JPEG inspection. This measures complete tool sets. Nine server calls encountered a busy worker across all six sessions. Some inspections were never retried.

## Provenance and reproduction

Base 0e80a81. The dated October smoke manifests for unified media and contact sheets have different video, audio and sheet source hashes. They cannot support matched-file comparisons. The local October runtime fixture hash matches the historic video_frame receipt. The historical VMM selects up to 100 keyframes and has no guarantee of inter-frame coverage. No original September/October conversation was verified as a source for labels.

Preregistration 6119733. Pilot engine 6e1ee1f. The runner, demo and scorer were committed at 7d1b2d6 along with post-pilot bounds and response clarifications. The saved demo JSON is from that revision. The restricted stdio adapter exposes only a newly generated fixture through MediaService. The normal registerMediaTools path is separately covered by real SDK stdio tests. An initial setup attempt ended without media because the noninteractive client could not approve tools. Its [failure record](evidence/setup-failure.json) is separate from the randomized run. The corrected run used read-only, synthetic-only tools, no shell, no plugins, no web, and ephemeral sessions. The live MCP service was untouched.

Bun 1.4.2, FFmpeg/ffprobe 6.1.1, Linux, Codex CLI 0.177.1. The local catalog fetched 2026-12-12 01:45 UTC advertised text and images for gpt-6-luna and text, images and audio for gpt-6.3-astra. The experiment requested gpt-6-luna at medium effort. No independent server-side model attestation. No native video input advertised here. No OCR, ASR, GPU model or real user media used.

| Command from project root | Outcome |
|---|---|
| `bun test --timeout 30000 tests/media-{audio,contact-sheet,catalog,mcp,unified,transcription}.test.ts` | exit 0, [baseline](evidence/baseline.txt) |
| `bun scripts/video2/demo.ts` | exit 0, schema and JPEG hashes independently checked |
| `bun test tests/media-evidence.test.ts` | exit 0, [detector](evidence/detector.txt) |
| `bun run typecheck` | exit 0 after correcting a misplaced error handler, see types1 and types2 |
| `bun test --timeout 30000 tests/media-*.test.ts` with ISYMCP_VIDEO_VISION_ENTRY pointing to the October dist/index.js | exit 1, [regression](evidence/regression1.txt) |
| `bun test tests/media-video.test.ts` on unchanged 0e80a81 with that same entry | exit 1, [original failure](evidence/provider-baseline.txt) |
| `python3 scripts/video2/pilot.py --run-luna-synthetic` | opt-in paid-quota operation, exit 0, individual statuses in pilot.json |
| `python3 scripts/video2/score.py <pilot-directory>` | exit 0, strict validity and diagnostic scores |
| `bun test tests/media-pilot.test.ts` | exit 0, [serialized follow-up mode](evidence/followup.txt) |

The optional legacy Video Vision provider failed before handshake. Starting its local entry directly reported a missing @modelcontextprotocol/sdk/server/index.js. The same failure occurs on the original branch. The new inspector uses FFmpeg directly. No live dependency changes. Test log copies mask local home paths and trim trailing spaces. Original logs remain local. Post-hoc scoring accepts explicit nested interval arrays only, without changing any numerical endpoints. The subsequent opt-in --structured mode requests an output schema and serializes calls. Local checks validated queue behavior, budgets and the schema against saved answers. A separate structured replication followed.

## NOT_DEMONSTRATED

Astra with native video, B versus A parity, generalization, model-level prompt injection resilience, real speaker changes, semantic audio, OCR, long episodes, and independent human summary scores remain untested. The transient text regression checks that the detector treats text as pixels. The new scanner provides change candidates and optional crops. It does not guarantee detection of subtle motion, dissolve boundaries, tiny text or every flash. Audio continuity errors mark audio unknown. Source sample-rate transitions are not exhaustively characterized. Peak RAM, GPU usage, quota percentages, disk peaks and money cost were not measured. Local decode has time, format, allocation and output limits but no separate OS resource sandbox. No deployment or remote publication was performed.
