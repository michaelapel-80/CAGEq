A fix for the new rolling oscilloscope: its brightness now stays the same at any frame rate.
Everything from 0.22.0 is below.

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
