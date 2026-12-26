EQ changes no longer go unheard, the scopes can make up for streaming services turning music down, and
bands stay put while you drag them.

**If you use CAGEq's own audio engine:** this version comes with a new one. Click **Update engine** when
CAGEq offers it. The fix for unheard changes is mostly in the engine, so updating the app alone isn't
enough.

- **New:** a gain for the oscilloscope and the vectorscope, at the bottom right of both. Streaming services
  turn loud music down, which makes the picture small; this scales it back up. Set it by hand, or let
  **Auto** follow the peaks: it goes down at once and up slowly, by at most +12 dB. It only changes the
  picture, never the sound, and starts at 0 dB each time you start CAGEq.
- **New:** a **folded** view for the vectorscope, a half circle that makes better use of the space, next to
  XY and Rotated. It's the default for new installs; if you've used CAGEq before, your view stays as it is,
  and you can switch in the vectorscope's settings.
- **New:** when you move, add or remove a band, the columns slide to their new places, and the band you
  moved or added stays outlined for a moment, so you don't lose sight of it.
- **Fixed:** with CAGEq's own engine, EQ changes sometimes didn't reach the sound after playback had
  stopped and started again, although the chart and the instruments showed them. If changes still don't get
  through, CAGEq now says so.
- **Fixed:** the bands no longer change places while you're still dragging a frequency, only once you let go
  or confirm the value.
- **Improved:** the engine can be updated right from the notice.
- **Improved:** with HDR on, the oscilloscope and the spectrum analyzer have a glow setting of their own, and
  the presets make better use of the extra brightness.
- **Improved:** short transients show up closer to their full height on the triggered oscilloscope. If you've
  used CAGEq before, set **Ease** to 4 in its settings, or use Reset.

**Coming from a version before 0.25.3?** That one had a security fix for CAGEq's own audio engine. If CAGEq
offers **Repair permissions**, please accept it.
