The scopes' automatic gain is steadier, the noise tone no longer sits right in the middle of your head,
and the instruments' settings panels got some fixes.

- **Improved:** the scopes' **Auto** gain no longer turns up the quiet passages within a track, and a single
  glitch no longer pulls it down for a long time.
- **Improved:** the tunable tone's noise band has a touch of width between the ears, so it isn't stuck in the
  middle of your head. The bass and the sine stay mono, and the level is the same as before.
- **Improved:** the triggered oscilloscope shows a flat line when nothing is playing, instead of going empty.
- **Changed:** **XY** is the vectorscope's default view for new installs again. If you've used CAGEq before,
  your view stays as it is; Folded and Rotated are still in its settings.
- **Changed:** the oscilloscope's **Ease** now defaults to 6, for a steadier picture. The last release
  suggested 4 if you've used CAGEq before; to get the new default, set it to 6 or use Reset.
- **Fixed:** with an instrument's settings open, you could hit controls hidden underneath the panel.
- **Fixed:** on a large or maximised window, the settings panels no longer get needlessly tall.
- **Under the hood:** downloads now use Windows' own encryption and certificates, and many of the packages
  CAGEq is built with are up to date.

**Coming from 0.26.0?** CAGEq's own audio engine hasn't changed, so there's nothing to update there. From an
older version, click **Update engine** when CAGEq offers it, and accept **Repair permissions** if it asks.
