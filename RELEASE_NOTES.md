The spectrum analyzer now uses your HDR screen too, and the loudness meter no longer gets stuck. The notes
for 0.25.1 and 0.25.0 are below.

- **New:** on a screen with HDR turned on in Windows, the dense parts of the spectrum analyzer's trace
  are brighter than white instead of washing out, as in the other two scopes. It can be turned off, and
  its brightness set, in the instrument's settings.
- **Fixed:** the LUFS bar got stuck when a player stopped abruptly, without fading out. The sound before
  the stop also counted towards the loudness of whatever played next, for up to 3 seconds.

**0.25.1:** HDR in the oscilloscope and the vectorscope now costs next to nothing.

- **Improved:** with HDR on, the instruments take about half the processor time for drawing that they did
  in 0.25.0, hardly more than with HDR off. The picture is the same.
- **Fixed:** after a crash of the graphics driver, HDR stayed off until the view was opened again.

**0.25.0:** The oscilloscope and the vectorscope now use your HDR screen.

- **New:** on a screen with HDR turned on in Windows, the dense parts of the oscilloscope's and the
  vectorscope's trace are brighter than white instead of washing out, so you can see detail in them.
  Everything else looks as before. HDR can be turned off, and its brightness set, in each
  instrument's settings. Ordinary screenshots and recordings don't capture it.
- **Improved:** when a kick drum and a bass line take turns, the spectrum analyzer shows both, not one
  tone halfway between them.
- **Improved:** a loud second note an octave above the bass gets its mark.
- **Improved:** the marks and the readout are much steadier on a narrow band of noise, such as the
  tunable test tone's.
- **Improved:** above 2 kHz, only tones that last get a note name, not every short blip.
- **Fixed:** on a fast sweep, the mark could get stuck on the way.
- **Fixed:** a kick could get two crosses, one of them left over from the note before it.
