# Shared bar hit testing (#338)

The 5.8.0 Windows native hit region treats the top bar's decorative `::after`
as draggable, covering the Settings close link even though the link itself is
`no-drag`. Both header styles reproduce it; marking the pseudo-element
`no-drag` also removes the blank caption's drag region. Use the bar's own
background color and inset shadow instead, for all shared bars, retaining the
glass gradient and scroll-driven blur. Do not change the header preference or
add a Desktop-only visual path.

Verify the existing solid/glass and floating/docked browser journeys and the
actual packaged Windows app, with OS-level clicks and window movement in both
styles before and after scrolling. Run Vitest, Playwright and Desktop builds.
