# soundloop

Local node-graph remixer for `.mp3` / `.wav` files. No dependencies beyond Node 18+.

```sh
node bin/soundloop.js samples        # or any folder with audio in it
npm link && soundloop ~/music/stems  # optional: install the `soundloop` command
```

Options: `--port N` (default 4747), `--no-open` (don't open the browser).
The graph autosaves to `.soundloop.json` inside the folder you opened; baked audio goes to
`soundloop-generated/` in the same folder.

## Using it

- **Assets** (top left): drag a file onto the canvas to create an audio node.
- **Connect**: drag from a node's right-hand circle onto another node. Several lines from
  one circle play at the same time; a line back to an earlier node loops.
- **Split**: select an audio node, click the waveform (or type a time), press *Split*.
  Wheel zooms the waveform, Shift+wheel scrolls it, Space auditions from the cursor.
- **Adjust a cut**: drag the green start/end handles in the waveform, or nudge the last
  touched handle/cursor with ← → (1 ms; Shift 10 ms; Ctrl one sample), or type a time.
  The two halves of a split move together; hold Alt while dragging to move one alone.
  Triangles at the bottom mark the cuts of other nodes from the same file: click a handle
  (or set the cursor), then a triangle, to move it exactly onto that cut.
- **Select, copy, paste**: Shift+click adds nodes to the selection (they drag and delete
  together; Ctrl+A selects all). Ctrl+C / Ctrl+X / Ctrl+V copy, cut and paste; lines
  between the copied nodes come along. Pasted nodes appear under the pointer.
- **Mixer**: the strips at the bottom right work like the strips of a DAW mixer. There is
  one for the master output and one for every selected audio node (Shift+click nodes to see
  several side by side).
  - *Faders*: one per channel (left and right, or more for surround files), in dB from -inf
    to +12. Drag one (it moves from where it is), use the wheel, hold Ctrl for fine steps,
    double-click for 0 dB, or type a value into the dB field above it.
  - *Coupling*: neighbouring faders are coupled, so moving one moves the others and keeps
    the dB difference between them. Click the link button between two faders to open that
    coupling and set them separately; click again to couple them as they now stand. A file
    with five channels has four couplings, one between each pair of neighbours.
  - *Channel mute*: the button under each fader mutes that channel alone, coupled or not.
  - *Meters*: peak level with a hold line, per channel after its fader (on the master: what
    leaves the app). The number on top is the highest peak so far and turns red above 0 dB;
    click a meter to clear it.
  - *Pan knobs*: one above each fader, placing that channel between the left and right
    speaker. By default the left channel is hard left and the right channel hard right, so
    the file plays as it is. Turn the left channel to the centre and it plays on both
    speakers; cross the two and the sides are swapped. Drag, wheel, double-click to put a
    channel back in its usual place. The pan law is equal power: a channel in the centre
    is 3 dB down on each speaker, so it sounds as loud as it does on one side.
  - *M / S*: mute and solo the whole node. Ctrl+click clears it on every node,
    Ctrl+Alt+click leaves it on this node only. A muted node keeps playing through the
    graph, silently. Muted and soloed nodes are marked on the graph.
  - Files that are not stereo start from the standard mix-down to two speakers: centre in
    the middle, surrounds at -3 dB on their sides, the LFE channel left out, and a mono
    file at full level on both speakers. Their pan knobs start in those places.
  - Node settings are saved with the project and can be undone; the master strip is
    remembered by the browser.
- **Bake**: *Bake* writes the selected audio node(s) to `soundloop-generated/<file>.<id>.wav`
  inside the folder you opened (16-bit WAV, channel volumes and channel mutes applied; pans, mute and solo are not). A baked node stays linked to
  its file: change the node and the file is rewritten shortly after.
- **Spectrum editor**: *Spectrum* opens a spectrogram of the selected node. Paint with the
  eraser to remove sound by time and frequency (Restore paints it back; E / R switch tools,
  `[` `]` resize the brush, Space previews the result, Ctrl+Z undoes a stroke). *Done* (Esc)
  saves the strokes to `soundloop-generated/<file>.<id>.mask.json` and bakes the edited audio
  to `<file>.<id>.wav` beside it. The node keeps pointing at the original file, plays the
  edited version, and is re-rendered and re-baked shortly after you resize it.
- **Undo / redo**: Ctrl+Z / Ctrl+Shift+Z.
- **Play**: ▶ on any node starts a playing front there; ■ on a playing node removes its
  front. **Pause** freezes every front, **Reset** stops everything and resets counters
  and class scripts.
- **Seek**: with an audio node selected, click the time ruler above the waveform (or
  *Play from here*) to move its front to that position, or start one there.
- **Delete** removes the selected node or line.

## Wait nodes

A front arriving at a wait node is held there, silently, before it moves on. Pause freezes
the countdown and ■ on the node removes the waiting front.

- **Wait** – a fixed number of seconds.
- **Random wait** – a random time between two values.
- **Script wait** – your JavaScript returns the seconds to wait: a stateless *function*
  `(sources, destinations) => seconds`, or a stateful *class* with `next()`, built once
  per Reset exactly like the Script branch node. If the code fails or returns something
  that isn't a non-negative number, there is no wait and the error is shown on the node.

## Branch nodes

- **Counter** – takes branch 2 until its count is used up, then branch 1. Refills on Reset.
- **Random** – picks one branch by weight.
- **Script** – your JavaScript picks the output:
  - *Function* (stateless): `(sources, destinations) => outputNumber`
  - *Class* (stateful): constructed once when playback first starts and again only after
    Reset; `next(sources, destinations)` returns the output number.

  `sources` is the nodes wired into the input (`{ id, type, name, active }`), `destinations`
  has one entry per output (`{ index, targets }`). If the code throws or returns something
  that isn't a valid output, output 0 is taken and the error is shown on the node.
