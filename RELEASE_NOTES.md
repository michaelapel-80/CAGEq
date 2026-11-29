A clearer oscilloscope on dense and bass-heavy content.

- **Changed:** the triggered oscilloscope now eases its trace from one picture to the next instead
  of jumping. Under deep bass or a reverb tail the picture can only change a couple of dozen times
  a second, which used to look like dropped frames; it now moves smoothly, and dense content reads
  much clearer. A new Ease setting controls it (0 turns it off).
- **Changed:** shorter, crisper oscilloscope trail presets, and the beam's speed dimming is back to
  a real beam's by default.
- **Changed:** the oscilloscope's trigger filter defaults to 120 Hz again, which with the easing
  above locks more smoothly on most music.
- **Fixed:** the oscilloscope could freeze for a moment when its trigger lost the signal; it now
  free-runs until the next trigger, as a scope's auto mode does. Changing the trigger filter no
  longer briefly unsettles the lock.
- **Fixed:** the level meter's top edge now shows on music instead of reading soft and low.
- **Fixed:** the spectrum backdrop behind the EQ curves stayed blurry in a large or full-screen
  window; it's drawn at the screen's resolution now.
