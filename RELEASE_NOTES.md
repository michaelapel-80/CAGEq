Fixes a stutter in 0.23.2 when switching views. The notes for 0.23.2, 0.23.1 and 0.23.0 are below.

- **Fixed:** once the window had been minimised, every switch between Eq, Spectrum and Scope froze the
  instruments for a moment, until CAGEq was restarted. A minimised window still stops drawing.

**0.23.2:** Uses far less power when nothing is playing or the window is minimised.

- **Improved:** the instruments stop drawing once there's no sound and their trails have faded, and
  start again as soon as there is. Until now, silence cost as much processor and graphics time as
  music; now it costs next to nothing.
- **Improved:** a minimised window no longer goes on drawing in the background.
- **Improved:** the loudness readings and the spectrum take less processor time. The loudness
  readings also no longer cost more the longer CAGEq has been running.
- **Fixed:** the level meter's peak mark no longer creeps down a little after a short peak. It stays
  put, then falls in one go.

**0.23.1:** Smoother motion on the spectrum analyzer.

- **Improved:** the spectrum analyzer draws its motion as one continuous smear, as the oscilloscope has
  since 0.23.0. Before, a fast rise or fall left a stack of separate lines, further apart the bigger
  the window. Fast moves look softer for it; steady parts look the same.

**0.23.0:** A test beep for checking sound against picture, smoother motion on the oscilloscope, and a fix for a
slot switch that could leave the wrong correction playing.

- **New:** the test-tone generator has an A/V sync beep: a short beep every second (adjustable) over a
  quiet tone. The level meter, vectorscope and oscilloscope jump as it plays, so you can see whether
  what you hear is in step with them. If the sound comes later, your output adds delay Windows
  doesn't know about, as Bluetooth headphones often do.
- **Improved:** the triggered oscilloscope draws the motion between two pictures as one continuous
  smear. Before, it was made of separate copies, which showed as individual lines on a large or
  full-screen scope window.
- **Changed:** the spectrum analyzer's default glow is a little higher.
- **Changed:** the hint about infrasound no longer presents a high-pass as a neutral fix. It
  audibly shifts the timing of the lowest bass, which can sound tighter or looser depending on the
  mix, so compare by ear.
- **Fixed:** switching to a slot that still had to be calculated, and away again before that was done,
  could leave its correction playing while the other slot was shown.
- **Fixed:** switching slots back and forth very quickly no longer ignores the second switch, and
  Ctrl+A, Ctrl+S and Ctrl+D no longer switch slots.
- **Fixed:** a tone right at 1 kHz no longer flips between "1000 Hz" and "1.00 kHz" in the readouts.
- **Fixed:** switching to a slot with a high-pass no longer brings up scroll bars in full screen.
- **Fixed:** the instruments recover in some rare cases where they could have stayed blank.
