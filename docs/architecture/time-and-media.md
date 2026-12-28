# Time and media architecture

Soundscaper and Framescaper edit audio and video without reducing every
coordinate to seconds. A project instead preserves the domain in which a value
was authored, then resolves that value for a particular runtime consumer.

This document describes the invariants that timing code must preserve. The
implementation, validators, compatibility register, and tests are authoritative
when details differ from this overview.

## Coordinate authorities

The common timeline coordinate is an integer sample frame at the document's
`project.sampleRate`. It is the interchange point for playback, waveform,
navigation, and other audio-clock consumers; it is not the persisted authority
for every kind of time.

Each coordinate has one owning domain:

| Coordinate | Persisted authority |
| --- | --- |
| Absolutely placed audio | Integer timeline sample frames |
| Musically placed audio and markers | Exact rational beats |
| Video placement and extent | Integer sequence frame index and count |
| Video source in/out | Source frames or the source's own timebase |
| Ordinary tempo event | Exact rational beat position |
| Sample-locked tempo event | Integer timeline sample position |
| Signature event | Integer bar index |
| Warp or retime point | An outer-domain/source-domain coordinate pair |

Milliseconds, decimal ticks, and floating-point seconds are presentation or API
values, not stable timeline identities. Boundaries are compared, sorted, and
used as map keys; their representation must therefore be exact and associative.

A clip can contain several authorities at once. Its timeline position, source
in-point, duration, musical anchor, and retime map must not be conflated merely
because a UI can display all of them as timecode.

Branded `SampleFrame`, `VideoFrame`, and `SourceTicks` types make accidental
cross-domain arithmetic visible in TypeScript. Their definitions and the exact
conversion primitives live in
[`timeline-time.ts`](../../src/common/editor/timeline-time.ts).

## Exact values and rounding

Rates, beats, tempo values, and authored curve coordinates use reduced rational
values. Conversions compose the integer numerator before division and use
`BigInt` internally when ordinary integer arithmetic cannot remain exact. This
exactness belongs at edit, validation, and planning boundaries; it is not a
requirement to run per-sample or per-pixel processing with `BigInt`.

Every conversion to an integer names its rounding purpose. The shared policies
are defined in
[`timeline-rounding-policy.ts`](../../src/common/editor/timeline-rounding-policy.ts):

- `point` chooses the nearest representable point.
- `enclosingStart` rounds toward the outside of a range's start.
- `enclosingEnd` rounds toward the outside of a range's end.
- `directional` follows the direction of the edit.

Resolve endpoints from the same absolute origin, then subtract them to obtain a
duration. Do not add independently rounded durations: at fractional frame rates
that accumulates drift and can make adjacent ranges disagree about a boundary.

Rounding is a named semantic decision, not a helper default to copy casually.
New conversions should expose the policy at the boundary where loss of exactness
occurs and test both positive and negative directions where applicable.

## Runtime projection

Playback and rendering code do not interpret heterogeneous persisted clip
coordinates directly. The shared
[`runtime-clip-projection.ts`](../../src/common/editor/runtime-clip-projection.ts)
resolves a project to absolute sample boundaries and, for video, the applicable
frame coordinates. Projected clips identify their coordinate domain as
`resolved-samples`.

The projection is the shield between document semantics and runtime consumers:

1. validators establish one authoritative persisted representation;
2. the projection resolves tempo, sequence, and anchor semantics once;
3. playback, preview, export, composition, navigation, transitions, and waveform
   code consume the resolved view;
4. runtime-derived sample positions are not written back as caches.

Persisting derived sample caches would create two authorities after tempo or
sequence changes. Where a format deliberately contains redundant evidence, a
mismatch is rejected instead of silently repaired.

The projection carries an internal version and an unforgeable runtime brand.
Consumers that require resolved coordinates should assert that boundary rather
than accept objects which merely resemble projected clips.

## Sequences and source timing

A sequence rate is rational and is distinct from the rate reported by a video
source. The same source may be edited into differently rated sequences. Drop
frame and start timecode affect display and interchange; they do not replace the
underlying frame index.

[`sequence-timing-model.ts`](../../src/common/editor/sequence-timing-model.ts)
derives the sequence view shared by rulers, readouts, and controllers.
[`sequence-timecode.ts`](../../src/common/editor/sequence-timecode.ts) owns
timecode parsing and formatting.

Source timing remains source authority:

- constant-frame-rate media maps through its exact rational rate;
- variable-frame-rate media maps through an immutable presentation-timestamp
  index;
- the final VFR frame has an explicit duration rather than an inferred open end;
- presentation timestamps and frame ordinals remain distinguishable.

The VFR index is an external, digest-bound binary asset, not a large table in
project JSON. Its canonical encoding, summary, and integrity checks are owned by
[`video-timing-asset.ts`](../../src/common/editor/video-timing-asset.ts) and
[`video-timing-asset-reference.ts`](../../src/common/editor/video-timing-asset-reference.ts).
Exact source-boundary lookup is exposed through
[`video-source-timing-view.ts`](../../src/common/editor/video-source-timing-view.ts).

Probed source characteristics preserve uncertainty. Unknown rotation, field
order, color, or rate facts remain `null`; validators and consumers must not
invent plausible defaults and then persist them as observations. The closed
probe record is defined by
[`video-source-characteristics.ts`](../../src/common/editor/video-source-characteristics.ts).

## Editing across domains

Quantization belongs to the operation, not to each affected clip. Two small
sample deltas rounded separately need not equal their combined frame delta, so
per-clip conversion can make a group edit non-associative.

The mixed-domain rules are:

- an operation touching video conforms once to a whole sequence-frame delta;
- video placement and extent change in frame space;
- linked audio endpoints are recomputed from the resolved video endpoints;
- linked audio may change by one sample at fractional rates to remain exactly
  aligned with the video presentation range;
- unlinked audio in that operation moves by the resolved absolute sample delta;
- audio-only operations retain sample resolution;
- slip edits change source coordinates without changing presentation placement.

The frame-canonical planners under
[`src/common/editor/`](../../src/common/editor/) implement trim, ripple, roll,
slide, slip, and rate-stretch semantics. In particular,
[`frame-canonical-trim-planning.ts`](../../src/common/editor/frame-canonical-trim-planning.ts)
shows the endpoint-based linked-audio rule. A new edit operation should reuse
these planners or state why its domain contract is different.

An A/V link represents a shared presentation anchor, not equality between two
stored coordinate records. Validation compares the resolved presentation
ranges.

## Folder content editing

Folder content commands resolve descendants from sequence `trackNodes`, never
from mounted or visible rows. Collapse is presentation state. The folder menu
and shortcut inventory expose explicit selection, split, gap-preserving delete,
and ripple cut/delete/clipboard insert commands without default bindings.
Selecting folder contents opts into pointer time selection on its overview.

The edit controller reuses the existing split, range, clipboard, frozen-track,
and product command paths. Scoped insertion maps clipboard lanes only within
the folder and prepares collision/split identities across every descendant
media track, including lanes receiving no pasted clips. A mismatch refuses
instead of creating tracks outside the subtree. Locked descendants and A/V
links crossing its boundary refuse before mutation. Each edit remains one
history transaction, with the normal product metadata preservation rules.
This is explicit folder targeting, not a persistent linked-track group.

## Tempo, warp, and retime

Tempo events and musical anchors use exact beats. Ordinary maps derive samples
from beat positions; `sampleLocked` maps are the explicit exception in which
event sample positions remain fixed. Tempo integration rounds once from the map
origin so edits do not accumulate segment-local errors.

Audio warp and video retime share the idea of an ordered breakpoint map but not
all behavior:

- audio warp is strictly forward and increasing;
- video retime can contain forward, reverse, and freeze regions;
- the current video curve also supports exact forward and reverse ramps;
- outer positions are ordered and bounded;
- authored maps are capped at 4,096 points;
- evaluation and inversion retain exact rational coordinates until a named
  output boundary requires rounding.

Audio rules are owned by
[`audio-warp-domain.ts`](../../src/common/editor/audio-warp-domain.ts). Video
curve validation and exact integration are owned by
[`video-retime-curve.ts`](../../src/common/editor/video-retime-curve.ts), with
runtime mapping and export cadence in their neighboring `video-retime-*`
modules. Do not make an audio map accept freeze or reverse merely because the
lower-level breakpoint evaluator can represent them.

## Proxies and derived media

Ordinary video import can use timing declared by a single identified AVC,
HEVC, VP8, VP9, or AV1 track before trying a full decoder probe. The Matroska
fast path requires a declared final picture duration, one visible picture per
block, and the segment clock. Where the source provides insufficient timing
evidence, the decoder probes still run in their existing order. The playback
runtime admits the original codec and container independently of timing.

Video import publishes the original, its exact timing asset, and any extracted
playable PCM before starting disposable thumbnails and waveform analysis. The
import busy claim ends at that publication, so editing does not wait for the
filmstrip or preview-media activation. Original/timing persistence and audio
preparation overlap, and both paths settle before rollback can remove assets.
Timing publication returns its byte-verified index, which import leases before
the clip commit until preview activation takes over. Editing can use exact
frame boundaries while preview media is still loading.
Preview pixels and waveform peaks publish independently as they
become available, without adding history entries or replacing the decoder URL.
Background jobs belong to the active project lifetime and check each source's
content identity before publishing. Project changes, source removal or replacement,
and controller disposal fence late results; derivative failures never roll back
the committed import. Repeated capture failures stop the remaining filmstrip.
Filmstrip captures prefer the nearest container-reported keyframe to each
five-second grid point, keeping its actual source timestamp. Exact capture is
the fallback when that index is unavailable. Playback, edits, and presentation
effects continue to use their exact authored timing.

Standalone decoded-audio imports likewise commit playable PCM before waveform
analysis. Incremental PCM and compressed-audio streams build peaks during the
existing bounded decode pass, activate their chunk provider, and defer optional
peak-cache persistence until after the clip commit. These analysis jobs check
project generation and source content identity before publishing; failures do
not remove committed clips or add history entries.
Standalone analysis runs one job at a time; queued decoded imports retain source
metadata and read persisted PCM chunks instead of keeping whole decoded buffers.

Full-spectrum destructive Apply uses bounded PCM reads and a persistent worker
for admitted fixed-length effects, independently of selection size or memory
ceiling. Timeline ranges, exact selected clips and source-editor selections
share this path; source edits stream untouched prefix/suffix PCM into the new
source. Normalize, loudness normalization, DC removal and no-clipping Amplify
measure the complete selection before replaying it. Amplify's dialog default
likewise retains only the measured peak. Float32 stage boundaries, filter and
RNG history, channel linking and lookahead survive packet boundaries.

The worker prefetches at most one programme packet while the sink writes its
preceding output; detector reads stay serial with programme preparation. Each
sink write is acknowledged before another output packet can be delivered.
FIR EQ retains the offline FFT geometry and accumulation order. Click removal
uses its finite final-window rule; Auto Duck closes its detector at the exact
selection end before draining delayed programme audio. Offline Echo parameter
ranges stay independent of live ranges, and its complete delay history is
charged before allocation. DSP histories, packets and waveform peaks are
budgeted separately from duration.

Macros containing admitted causal effects and analysis/gain steps use the same
writer. Contiguous causal steps share one streaming pass; analysis barriers
stage bounded media, preserving the authored rack prefix and each Float32
stage. Intermediate media are removed before publication. Results and waveform
peaks are written incrementally and registered as playable chunk sources before
one atomic edit for all targets. Cancellation, stale ownership and failed writes
remove staged sources. Spectral selections, duration-changing effects, pitched
processing and macro racks without an admitted streaming adapter retain their
existing processing and memory admission paths. The reusable
`node --import tsx scripts/benchmark-streamed-selection-effects.mjs` probe
compares kernel throughput; its separate memory modes exclude browser rendering
and storage and must not be presented as application throughput measurements.

Electron admits up to 4 GiB of estimated peak effect memory by default. The
Advanced preferences page offers an effect memory limit in whole GiB, applied to
the next preparation, preview or effect/macro run and persisted across restarts.
Browser processing retains its 256 MiB allowance even when a desktop preference
is present. These admission limits do not reserve RAM or change individual DSP
or WebAssembly allocation constraints.

A proxy is an authenticated derivative, never a new timing authority. It is
bound to the exact original generation, content identity, and timing facts from
which it was made. Preview may use a conforming proxy, while export and delivery
remain original-authoritative.

The streamed media writer copies caller bytes before it waits on staging. It
allocates a reusable pending buffer on the first nonempty emission and waits
for the sink to acknowledge each view before reusing its bytes. The buffer is
released at publication or rollback. A write that crosses a chunk boundary
fills the remaining space and saves just the suffix for the next chunk.
The IndexedDB fallback counts the inventory before fetching a body in the
same transaction. A retained media load can read two exact keys per
transaction when the first row is a byte-backed chunk with matching ownership
and extent. A missing, foreign, or legacy Blob row ends that page. Cancellation
joins the active read and stops further requests. Encoded capture iterates one
body at a time so replay can stop at the acknowledged prefix.

Retained media loads, proxy claims, catalog-original verification, and
encoded capture recovery can hash byte-backed chunks from the stored buffers.
Catalog inspection refuses excess chunks before opening any payload. A short
inventory can report a missing chunk after validating the existing rows.
Catalog verification validates the remaining inventory before opening a legacy
Blob and joins pending Blob reads during cancellation. Byte-backed chunks
keep their existing storage format.

Owned memory cleanup validates chunk metadata before deleting any row.
Malformed tail rows refuse the operation, and prefix rows and unrelated
generations remain in custody.

Encoded capture takes an immutable view of each packet before measuring it.
The default digest and durable writer share one byte snapshot per chunk.
IndexedDB recovery creates a Blob only after the stored bytes pass digest
verification. Replay also checks that split fragments agree on packet size in
chunks, presentation time and duration, and that packet timestamps remain
contiguous throughout the acknowledged prefix.

Proxy timing must reproduce the original frame-boundary view. The proxy
container's audio is ignored; project audio remains the audio authority. The
relationship and conformance rules live in
[`video-proxy-relationship.ts`](../../src/common/editor/video-proxy-relationship.ts)
and
[`video-proxy-timing-conformance.ts`](../../src/common/editor/video-proxy-timing-conformance.ts).

Missing, stale, or nonconforming derived media produces an explicit unavailable
or fallback state. It must not silently change source mapping or export timing.

## Persistence and compatibility

Project schema validators own the exact wire representation. Runtime projection,
timecode labels, evaluated samples, decoder state, and viewport-dependent values
are derived and do not belong in project JSON.

Feature registration and preservation are governed by
[`project-feature-capabilities.ts`](../../src/common/editor/project-feature-capabilities.ts)
and the machine-readable
[`project-compatibility.json`](../../config/project-compatibility.json). A new
timing-bearing field must be registered with its owning feature so another
product can reject or preserve it deliberately rather than partially interpret
it.

Current-format validators reject ambiguous or contradictory timing data. They do
not guess a source rate, normalize an invalid authored boundary, or silently
pick one of two competing authorities.

A copy-on-write point read tries the newest generation's exact chunk key
first. Older candidates use bounded IndexedDB key queries, followed by one
read of the winning payload. Each point read checks the returned key,
generation token and index before decoding. When cancellation arrives
between those steps, the current transaction settles before the reader
returns, and a pending key lookup cannot start a payload read.
New overlays record a bounded inventory of replacement positions. Playback
checks those positions before inheriting older samples, and materialization
checks each stored replacement against the same inventory. For older overlays
that record only a replacement count, a missed owner lookup checks its indexed
count before playback falls through to an earlier generation.

Ordered copy-on-write playback checks the extent of every stored
replacement, including rows covered by a newer replacement. Flattening
checks the same extents before publishing a new source. Memory mode reads
the PCM payloads selected by those geometry checks. Cancellation stops
subsequent geometry pages before they open.

Copy-on-write edits capture authored metadata and replacement arrays at
admission and load the streaming and materialization code on demand. A
temporary lease protects each staged PCM generation from concurrent cleanup.
IndexedDB verifies the lease with every staged chunk and consumes it in the
same transaction that publishes the source and checks its immutable bases.
The installed offline shell includes the deferred PCM readers, source deletion,
and provenance needed by the first sample edit. Packaged stylesheets carry the
timeline cursors without separate requests.

Random PCM reads and ordered playback check each chunk against its source's
declared frame extent. Ordered playback admits consistent chunk and frame
inventories, tracks the sequence through its declared end, and checks each
copy-on-write generation before decoding the winning body. A pinned external
source must return the same sequence and extent as its captured metadata.
Ordered source traversal and legacy OPFS packet reading load on demand.
Legacy planar decoding checks the source channel count, including legacy OPFS
headers for chunks covered by an edit. A cached OPFS container index represents
the physical source generation and byte length. Async File snapshots also carry
their modification timestamp. On a cold read, requests validate their declared
geometry against the admitted header and footer before loading packet entries.
Compatible readers share each physical read. Older metadata can take its
channel count and sample rate from the validated header. The index is read in
entry-aligned pages with a rolling CRC-32. The reader retains the parsed entries
and releases each page of index bytes.

The OPFS PCM cache retains up to 64 completed indexes and 32,768 packet
entries across them. Eviction removes the least recently used completed
indexes first. In-flight parses and active positional views keep their own
lifetimes. An index larger than the retention budget still serves its current
readers. The immutable index also supplies a shared positional concurrency
limit across reopened views. Cancellation joins an active size probe, shared
metadata read, index read, or decode before discarding its result. A cancelled
request cannot start the next metadata phase. Peers that still need the index
can continue.

Single-range OPFS reads can hand a native worker's exact transferred buffer
directly to the Blob consumer. The receiving worker client marks that
ownership once, after validating the returned range. Injected storage ports
still yield independent copies. An OPFS writer joins concurrent close calls
through one flush and ownership handoff. Cancellation before close reclaims
the staged body, and unverified reclamation blocks fallback. Cleanup retries
resume the unfinished release or removal under the staged generation's
receipt. Source staging retains its lease until body cleanup completes.
The document resolves the origin-relative OPFS directory before transferring
its handle to the worker. Both implementations use that same directory scope
for mutation locks.

A recording's stage receipt names its publishing owner. Reopening a receipt
checks that no published source still owns its generation. A successor starts
with an empty chunk stream, and cleanup can remove only chunks that the exact
lease still owns. Published and explicitly aborted receipts stay retired across
storage clear. Source staging records the physical OPFS pathname before opening
the file. Staging and deletion admission keep the path inventory within the
64 entries that recovery can inspect. Admission and discard serialize per receipt.
Opaque origins serialize memory stages within their own context. Discard fences
publication and IndexedDB chunk writes in the same transaction that deletes
existing staged chunks. If OPFS removal fails, recovery keeps the lease and
retries the recorded path after a restart. Successful physical cleanup releases
that lease. A discarded receipt without an admitted OPFS path has no pathname
authority. Active take recovery keeps its writer until abort succeeds and keeps
its journal if cleanup fails.
Deleting or discarding published media records the exact OPFS path when the
last source alias detaches. Deletion by source ID finishes any pending cleanup
first, even after the ID is reused. A later delete can explicitly remove the
replacement. Explicit deletion, replacement, and pruning preserve shared
PCM bodies while another source owns them. IndexedDB removes unowned chunks
in the metadata transaction. Take-cycle envelopes, including damaged envelopes
with identifiable media, also protect those sources from retirement. Recovery
may release its own generation when the exact envelope still matches in the
deletion transaction. IndexedDB loads the two recovery journals by key prefix.

Sample-block publication captures the map before waiting for its backing
source. A read session validates that map once against its physical mono
pool, then binary-searches the admitted ranges for each requested chunk.
Playback checks each backing chunk's frame and channel geometry before
copying samples. Cancellation lets the active pool read settle and stops
before opening another one. Releasing a PCM session rejects queued reads
promptly while joining active backend work.

## Verification

The focused executable specifications include:

- [`audio-editor-timeline-time.test.ts`](../../tests/audio-editor-timeline-time.test.ts)
  for rational conversion, tempo, rounding, and breakpoint behavior;
- [`audio-editor-runtime-clip-projection.test.ts`](../../tests/audio-editor-runtime-clip-projection.test.ts)
  for the resolved consumer boundary;
- [`audio-editor-video-timing-asset.test.ts`](../../tests/audio-editor-video-timing-asset.test.ts)
  for immutable VFR timing evidence;
- [`audio-editor-video-retime-curve.test.ts`](../../tests/audio-editor-video-retime-curve.test.ts)
  for exact curve semantics;
- [`audio-editor-video-proxy-timing-conformance.test.ts`](../../tests/audio-editor-video-proxy-timing-conformance.test.ts)
  for original/proxy boundary equivalence.

When changing a timing contract, test exact boundary equality, fractional rates,
non-default sample rates, negative-direction edits where supported, save/reopen,
and both preview and export consumers. A visually plausible result is not enough
if it creates a second authority or allows cumulative drift.
