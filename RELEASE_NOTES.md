A security fix, and uninstalling now removes everything. If you have ever set up CAGEq's own audio engine,
please update and click **Repair permissions** when CAGEq asks. The notes for 0.25.2 to 0.25.0 are below.

- **Security:** setting up CAGEq's own audio engine on a device, or taking it off again, left that device's
  effect settings in the Windows registry open to every program on the PC. A program already running on
  your PC could have used that to choose which installed audio effect Windows' audio service loads, and in
  combination with another weakness perhaps to gain higher rights. We know of no case where this
  happened. New setups no longer do this. **Updating alone doesn't repair it**, because the app has no
  administrator rights: CAGEq checks at launch and offers the repair, which needs one administrator
  prompt and doesn't interrupt the sound. If you only ever used Equalizer APO, you are not affected.
  - **You took the engine off, or uninstalled CAGEq?** The settings are still open. Install this version,
    click **Repair permissions**, then uninstall it again if you like.
  - The repair closes the access. It can't tell whether another program changed a device's effects before.
- **Fixed:** uninstalling CAGEq left its audio engine attached and running. It now goes too, after one
  administrator prompt, and whatever it had replaced on a device is put back. Updates keep it.
- **Fixed:** if something went wrong while CAGEq was starting, it could overwrite your presets and your last
  session with empty ones.
- **Fixed:** after a crash of CAGEq at the wrong moment, EQ changes no longer reached its audio engine.
- **Fixed:** the meters stopped on devices with a low sample rate, such as a Bluetooth headset in a call.
- **Fixed:** when the selected device was unplugged and came back, the meters stayed on the other one.
- **Fixed:** after a pause, sound from before it showed up again on the spectrum analyzer, and a single
  invalid sample could blank the meters for good.
- **Fixed:** the keyboard shortcuts work with Caps Lock on, and no longer interfere with the self-test.

**0.25.2:** The spectrum analyzer now uses your HDR screen too, and the loudness meter no longer gets
stuck.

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
