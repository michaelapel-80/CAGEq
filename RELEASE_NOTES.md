A steadier oscilloscope trigger on high tones, a choice of how steep its filter is, and a fix for
a slow main window after resizing.
The notes for 0.22.2, 0.22.1 and 0.22.0 are below.

- **New:** the oscilloscope's tuning panel has a Trig rolloff setting: how steeply the trigger
  filter rolls off above its cutoff, 24 dB/oct (the default, as before), 12 dB/oct, or off. The
  steep filter locks most steadily onto the fundamental of music. For test tones well above the
  cutoff, 12 or off keeps them steady where the steep filter loses them in noise.
- **Fixed:** high tones no longer make the triggered waveform jitter from side to side: a 1 to
  3 kHz tone wandered by up to a quarter of a period, and now holds still.
- **Fixed:** after resizing the window or switching to full screen, the Correction view could run
  at a low frame rate until you switched views a few times.
- **Removed:** the oscilloscope's bandwidth-limit setting.

**0.22.2:** Smoother instruments: switching slots no longer makes the oscilloscope stutter.

- **Faster:** the oscilloscope now draws on its own thread, so work elsewhere in the window (switching
  slots, editing bands) can't hold up its frames. In Roll mode, where every dropped frame shows as a
  jolt, slot switches used to cost a frame or two each; now they cost none.
- **Faster:** the window's own panels are now drawn on the processor instead of the graphics card,
  where redrawing them after a slot switch held up every instrument for up to 16 ms. This doesn't
  measurably change CPU use.
- **Faster:** a slot switch now updates the window once instead of three times.

**0.22.1:** A fix for the new rolling oscilloscope: its brightness now stays the same at any frame rate.

- **Fixed:** the oscilloscope's Roll mode was dimmer the lower the frame rate (a quarter as bright
  at 60 fps as at 240), and flickered when the frame rate didn't divide the display's refresh
  rate evenly. It now looks the same at every frame rate.

**0.22.0:** A tunable test tone for finding peaks and dips by ear, a true constant-slope tilt, and a rolling
oscilloscope for longer stretches of audio.

- **New:** a tunable test tone. Switch it on with the Tone button next to the Correction title and
  sweep it across the spectrum with the grip on the frequency axis (or the arrow keys); you hear
  it through your correction, so a peak or dip in your headphones stands out as the tone passes
  it. It can be a sine or a narrow band of noise. Boost and cut buttons drop a narrow band right
  where the tone is, and a band's T button puts the tone on that band and makes it follow the
  band's frequency.
- **New:** the oscilloscope's trigger-off mode is now Roll: the waveform scrolls from right to left
  across 0.5 to 10 seconds, so you can watch the dynamics of a whole phrase instead of a few
  milliseconds. It keeps the triggered trace's look, and its peak lines mark the highest peak
  still on screen. Roll has its own Glow setting.
- **Changed:** Tilt is now a true constant slope in dB per octave, straight from 20 Hz to 20 kHz
  around its pivot, instead of a pair of shelves. Saved tilts are converted to the nearest slope.
- **Changed:** the oscilloscope's default saturation is a little higher.
- **Fixed:** the test-tone generator window and the new tone no longer silence each other's sound
  while still showing it as playing, and the tone can't spoil a running self-test.
- **Fixed:** turning a band into a Tilt, or switching a band back on, can no longer push the
  correction past the 64-filter limit.
